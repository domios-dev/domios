pub use super::sync_fixture::{
    runtime_fixture, runtime_fixture_for_login, runtime_fixture_host_approvals,
    runtime_fixture_host_approvals_with, runtime_fixture_turn_scoped, runtime_fixture_with,
    runtime_fixture_with_capabilities, FixtureCapabilities,
};
use super::*;
use crate::multiplexer::types::Tab;

pub fn observe_login_account_gate(svc: &ServiceContext) -> tokio::sync::oneshot::Receiver<()> {
    let (reached, waiting) = tokio::sync::oneshot::channel();
    assert!(svc
        .set_ext(ExpectedLaunchCommit {
            stage: "login_account_gate",
            callback: Mutex::new(Some(Box::new(move |_| {
                let _ = reached.send(());
            }))),
        })
        .is_ok());
    waiting
}

pub struct RegisteredSession(String);

impl Drop for RegisteredSession {
    fn drop(&mut self) {
        stop_test(&self.0);
    }
}

pub fn register_session(session: Arc<Session>) -> RegisteredSession {
    let tab = session.context.lock().tab_id.clone();
    assert!(SESSIONS.lock().insert(tab.clone(), session).is_none());
    RegisteredSession(tab)
}

pub struct LiveRuntime {
    tab_id: String,
    pub peer: tokio::io::DuplexStream,
}

impl Drop for LiveRuntime {
    fn drop(&mut self) {
        stop_test(&self.tab_id);
    }
}

pub fn live_runtime(tab: &Tab) -> LiveRuntime {
    loaded_runtime(tab, None)
}

pub fn loaded_runtime(
    tab: &Tab,
    adapter: Option<Arc<dyn crate::agent::provider::AgentProvider>>,
) -> LiveRuntime {
    let (process, peer) = {
        let (host, peer) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(host);
        (
            Arc::new(Process::for_test(super::super::rpc::Client::attach(
                reader, writer,
            ))),
            peer,
        )
    };
    let mut state = RuntimeState::unloaded(tab.agent_session_id.clone());
    let epoch = state.begin();
    assert!(state.load(epoch, tab.agent_session_id.as_deref().unwrap()));
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: tab.agent_type.clone().unwrap(),
        adapter: Mutex::new(adapter),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch,
                tab_id: tab.id.clone(),
                binding_nonce: tab.session_binding_nonce.clone().unwrap(),
                thread_id: tab.agent_session_id.clone(),
                cwd: tab.cwd.clone().unwrap_or_default(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", state),
        cache: Mutex::new(Default::default()),
        host_publisher: Default::default(),
        auth: Mutex::new(RuntimeAuthState::SignedIn),
        login: TimedMutex::new("session.login", Default::default()),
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
    });
    SESSIONS.lock().insert(tab.id.clone(), session);
    LiveRuntime {
        tab_id: tab.id.clone(),
        peer,
    }
}

pub struct SignedOutRuntimeGuard(String);

impl Drop for SignedOutRuntimeGuard {
    fn drop(&mut self) {
        stop_test(&self.0);
    }
}

pub struct StoppedRuntimeGuard(String);

impl Drop for StoppedRuntimeGuard {
    fn drop(&mut self) {
        stop_test(&self.0);
    }
}

/// Inserts a session stopped by the person before an adapter was ever bound,
/// matching a cold start interrupted by Stop.
pub fn stopped_unloaded_runtime(tab: &Tab) -> StoppedRuntimeGuard {
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: tab.agent_type.clone().unwrap(),
        adapter: Mutex::new(None),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch: 0,
                tab_id: tab.id.clone(),
                binding_nonce: tab.session_binding_nonce.clone().unwrap(),
                thread_id: tab.agent_session_id.clone(),
                cwd: tab.cwd.clone().unwrap_or_default(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new(
            "session.state",
            RuntimeState::unloaded(tab.agent_session_id.clone()),
        ),
        cache: Mutex::new(Default::default()),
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
        process: crate::service::agent_runtime::process_slot::ProcessSlot::new(None),
        gate: tokio::sync::Semaphore::new(1),
        initialization: Default::default(),
        compaction: Mutex::new(Default::default()),
        abort_note: Mutex::new(None),
        history_retry: Mutex::new(None),
        older_history: Default::default(),
        pending_store_binding: Mutex::new(None),
        capacity_retry: Mutex::new(Default::default()),
    });
    session.recovery.mark_quiet_stop_if_current();
    SESSIONS.lock().insert(tab.id.clone(), session);
    StoppedRuntimeGuard(tab.id.clone())
}

pub fn signed_out_runtime(
    tab: &Tab,
    adapter: Arc<dyn crate::agent::provider::AgentProvider>,
) -> (tokio::io::DuplexStream, SignedOutRuntimeGuard) {
    let (process, peer) = {
        let (host, peer) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(host);
        (
            Arc::new(Process::for_test(super::super::rpc::Client::attach(
                reader, writer,
            ))),
            peer,
        )
    };
    let mut state = RuntimeState::unloaded(tab.agent_session_id.clone());
    let epoch = state.begin();
    state.degrade(epoch, &RuntimeFailure::SignInRequired);
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: tab.agent_type.clone().unwrap(),
        adapter: Mutex::new(Some(adapter)),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch,
                tab_id: tab.id.clone(),
                binding_nonce: tab.session_binding_nonce.clone().unwrap(),
                thread_id: tab.agent_session_id.clone(),
                cwd: tab.cwd.clone().unwrap_or_default(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", state),
        cache: Mutex::new(Default::default()),
        host_publisher: Default::default(),
        auth: Mutex::new(RuntimeAuthState::SignedOut),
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
        process: crate::service::agent_runtime::process_slot::ProcessSlot::new(Some(process)),
        gate: tokio::sync::Semaphore::new(1),
        initialization: Default::default(),
        compaction: Mutex::new(Default::default()),
        abort_note: Mutex::new(None),
        history_retry: Mutex::new(None),
        older_history: Default::default(),
        pending_store_binding: Mutex::new(None),
        capacity_retry: Mutex::new(Default::default()),
    });
    SESSIONS.lock().insert(tab.id.clone(), session);
    (peer, SignedOutRuntimeGuard(tab.id.clone()))
}

pub fn stop_test(tab: &str) {
    let session = SESSIONS.lock().remove(tab);
    if let Some(session) = session {
        if let Some(process) = session.process.close() {
            super::super::blocking::task(async move { process.finish().await })
                .unwrap()
                .unwrap();
        }
    }
}

#[cfg(test)]
pub(in crate::service) async fn publish_live_events(
    svc: &crate::service::ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<codeterm_plugin::agent_runtime::AgentRuntimeEvent>,
    at: u64,
) -> Result<(), super::super::model::RuntimeFailure> {
    super::super::subscriber::publish_live_events(svc, session, epoch, events, at).await
}

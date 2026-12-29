use super::Process;
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

type Factory = Arc<dyn Fn() -> Process + Send + Sync>;
static FACTORIES: LazyLock<Mutex<HashMap<String, Factory>>> = LazyLock::new(Default::default);
type Spawn = (HashMap<String, String>, Vec<String>, String);
static SPAWNED: LazyLock<Mutex<HashMap<String, Spawn>>> = LazyLock::new(Default::default);
static CLEANUP: LazyLock<Mutex<HashMap<usize, tokio::sync::watch::Receiver<bool>>>> =
    LazyLock::new(Default::default);
static END_ON_RECHECK: LazyLock<Mutex<HashMap<usize, tokio::sync::watch::Sender<bool>>>> =
    LazyLock::new(Default::default);

pub struct CleanupRegistration(usize, tokio::sync::watch::Sender<bool>);

impl CleanupRegistration {
    pub fn end_on_next_recheck(&self) {
        END_ON_RECHECK.lock().insert(self.0, self.1.clone());
    }
}

pub fn retain_child(
    process: &Arc<Process>,
) -> (CleanupRegistration, tokio::sync::watch::Sender<bool>) {
    let key = Arc::as_ptr(process) as usize;
    let (ended, pending) = tokio::sync::watch::channel(false);
    assert!(CLEANUP.lock().insert(key, pending).is_none());
    (CleanupRegistration(key, ended.clone()), ended)
}

pub(super) fn attempt_cleanup(process: &Process) {
    if let Some(ended) = END_ON_RECHECK
        .lock()
        .remove(&(std::ptr::from_ref(process) as usize))
    {
        ended.send_replace(true);
    }
}

pub(super) fn owned_cleanup(process: &Process) -> Option<tokio::sync::watch::Receiver<bool>> {
    CLEANUP
        .lock()
        .get(&(std::ptr::from_ref(process) as usize))
        .cloned()
}

impl Drop for CleanupRegistration {
    fn drop(&mut self) {
        CLEANUP.lock().remove(&self.0);
        END_ON_RECHECK.lock().remove(&self.0);
    }
}

pub(super) fn record_spawn_with_removals(
    tab: &str,
    env: &HashMap<String, String>,
    removals: &[String],
    cwd: &str,
) {
    SPAWNED
        .lock()
        .insert(tab.into(), (env.clone(), removals.to_vec(), cwd.into()));
}

/// The environment the host composed for the tab's latest fixture process spawn.
pub fn spawned_env(tab: &str) -> HashMap<String, String> {
    SPAWNED
        .lock()
        .get(tab)
        .map(|(env, _, _)| env.clone())
        .unwrap_or_default()
}

/// Environment variables explicitly removed for the tab's latest fixture process spawn.
pub fn spawned_env_removals(tab: &str) -> Vec<String> {
    SPAWNED
        .lock()
        .get(tab)
        .map(|(_, removals, _)| removals.clone())
        .unwrap_or_default()
}

/// The working directory of the tab's latest fixture process spawn.
pub fn spawned_cwd(tab: &str) -> Option<String> {
    SPAWNED.lock().get(tab).map(|(_, _, cwd)| cwd.clone())
}

pub struct Registration(String);

pub fn connected() -> (Process, tokio::io::DuplexStream) {
    let (host, peer) = tokio::io::duplex(16384);
    let (reader, writer) = tokio::io::split(host);
    (
        Process::for_test(super::Client::attach(reader, writer)),
        peer,
    )
}

pub fn controlled() -> (
    Process,
    tokio::io::DuplexStream,
    tokio::sync::watch::Receiver<Option<bool>>,
    tokio::sync::watch::Sender<Option<super::RuntimeFailure>>,
) {
    let (host, peer) = tokio::io::duplex(16384);
    let (reader, writer) = tokio::io::split(host);
    let (process, stop, ended) =
        Process::for_controlled_stop(super::Client::attach(reader, writer));
    (process, peer, stop, ended)
}

pub fn exited(code: i32) -> Process {
    let (mut process, peer) = connected();
    let reason = super::RuntimeFailure::ProcessExited {
        code: Some(code),
        signal: None,
        stderr: String::new(),
        requested: false,
    };
    process.client.close(reason.clone());
    process.ended = tokio::sync::watch::channel(Some(reason)).1;
    drop(peer);
    process
}

pub fn register(tab: &str, factory: impl Fn() -> Process + Send + Sync + 'static) -> Registration {
    assert!(FACTORIES
        .lock()
        .insert(tab.into(), Arc::new(factory))
        .is_none());
    Registration(tab.into())
}

pub(super) fn factory(tab: &str) -> Option<Factory> {
    FACTORIES.lock().get(tab).cloned()
}

impl Drop for Registration {
    fn drop(&mut self) {
        FACTORIES.lock().remove(&self.0);
        SPAWNED.lock().remove(&self.0);
    }
}

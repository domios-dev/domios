use super::*;
use crate::agent::chat_types::StructuredChat;
use crate::chatbackend::ChatBackendError;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const PLUGIN: &str = "opaque-reload-backend";

/// One VM generation of the plugin: sessions are named `<generation>:<tab>`.
#[derive(Clone)]
struct Generation {
    name: &'static str,
    busy: Arc<Mutex<HashSet<String>>>,
    closed: Arc<Mutex<Vec<String>>>,
    polled: Arc<Mutex<mpsc::Sender<String>>>,
    /// Refuses calls pre-entry, as the plugin runtime does while an install holds its bundle.
    refusing: Arc<AtomicBool>,
}

impl Generation {
    fn new(name: &'static str) -> (Self, mpsc::Receiver<String>) {
        let (sender, polled) = mpsc::channel();
        let generation = Self {
            name,
            busy: Arc::default(),
            closed: Arc::default(),
            polled: Arc::new(Mutex::new(sender)),
            refusing: Arc::default(),
        };
        (generation, polled)
    }

    fn session(&self, tab_id: &str) -> String {
        format!("{}:{tab_id}", self.name)
    }
}

impl ChatBackendProvider for Generation {
    fn id(&self) -> &str {
        PLUGIN
    }

    fn supports_session_config(&self) -> bool {
        true
    }

    fn open_session(&self, ctx: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok(self.session(ctx["tabId"].as_str().unwrap_or_default()))
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn poll(&self, session: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        if self.refusing.load(Ordering::SeqCst) {
            return Err(ChatBackendError::Busy("opaque refusal".into()));
        }
        let _ = self.polled.lock().send(session.to_owned());
        Ok(StructuredChat {
            done: Some(!self.busy.lock().contains(session)),
            ..Default::default()
        })
    }

    fn close_session(&self, session: &str) -> Result<(), ChatBackendError> {
        self.closed.lock().push(session.to_owned());
        Ok(())
    }

    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
}

/// Live chat tabs bound to `generation` through the restore path the product uses.
fn live_tabs(count: usize, generation: &Generation) -> (ServiceFixture, Vec<String>) {
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let tabs = (0..count)
        .map(|_| {
            let tab_id = mux.create_tab(&workspace).unwrap();
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.backing = TabBacking::ChatBackend {
                plugin_id: PLUGIN.into(),
                session_id: "persisted".into(),
            };
            tab.agent_type = Some(PLUGIN.into());
            tab.restored_from_snapshot = true;
            tab_id
        })
        .collect::<Vec<_>>();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .chatbackend_registry
        .register(PLUGIN, Arc::new(generation.clone()));
    for tab_id in &tabs {
        assert_eq!(
            fixture.service.chatbackend_reopen_if_restored(tab_id),
            Ok(Some(generation.session(tab_id)))
        );
    }
    (fixture, tabs)
}

fn backing_session(service: &ServiceContext, tab_id: &str) -> Option<String> {
    service.tab_chat_backing(tab_id).map(|(_, session)| session)
}

#[test]
fn reload_reopens_idle_tabs_on_the_new_vm_and_defers_a_working_tab_until_idle() {
    let (old, _) = Generation::new("old");
    let (fixture, tabs) = live_tabs(2, &old);
    let service = &fixture.service;
    let (idle, working) = (tabs[0].clone(), tabs[1].clone());
    old.busy.lock().insert(old.session(&working));

    let (new, new_polls) = Generation::new("new");
    service
        .chatbackend_registry
        .register(PLUGIN, Arc::new(new.clone()));
    let results = service.reopen_reloaded_chatbackend_tabs_now(PLUGIN);

    let result_for = |tab: &str| results.iter().find(|(id, _)| id == tab).map(|(_, r)| r);
    assert_eq!(
        result_for(idle.as_str()),
        Some(&Ok(ChatBackendRebind::Reopened(new.session(&idle))))
    );
    assert_eq!(
        result_for(working.as_str()),
        Some(&Ok(ChatBackendRebind::Deferred))
    );
    assert_eq!(backing_session(service, &idle), Some(new.session(&idle)));
    assert_eq!(
        backing_session(service, &working),
        Some(old.session(&working))
    );
    assert_eq!(*old.closed.lock(), vec![old.session(&idle)]);
    assert!(service.chatbackend_rebind_pending(&working));
    assert!(
        service
            .chatbackend_bound_session(PLUGIN, &old.session(&idle))
            .is_err(),
        "the replaced VM's adapter is released"
    );

    // The running turn is never interrupted; its end moves the tab.
    old.busy.lock().remove(&old.session(&working));
    let _ = service.chatbackend_poll(PLUGIN, &old.session(&working), None);
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let polled = new_polls
            .recv_timeout(remaining)
            .expect("the deferred tab never reopened on the new VM");
        if polled == new.session(&working) {
            break;
        }
    }
    assert_eq!(
        backing_session(service, &working),
        Some(new.session(&working))
    );
    assert!(old.closed.lock().contains(&old.session(&working)));
    assert!(!service.chatbackend_rebind_pending(&working));

    let settled = service.reopen_reloaded_chatbackend_tabs_now(PLUGIN);
    assert_eq!(settled.len(), 2, "{settled:?}");
    assert!(
        settled
            .iter()
            .all(|(_, result)| *result == Ok(ChatBackendRebind::Current)),
        "a second pass finds nothing left on the replaced VM: {settled:?}"
    );
}

fn assert_not_failed(service: &ServiceContext, tab_id: &str) {
    let mux = service.mux.read();
    let tab = mux.get_tab(tab_id).unwrap();
    assert_ne!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
    assert!(
        tab.boot_failure_reason.is_none(),
        "{:?}",
        tab.boot_failure_reason
    );
    assert_ne!(
        tab.agent_state.as_ref().and_then(|live| live.subtype),
        Some(QuestionSubtype::Error)
    );
}

#[test]
fn only_a_typed_refusal_counts_as_busy() {
    assert!(is_admission_busy(
        &ChatBackendError::Busy("opaque".into()).to_string()
    ));
    for reason in [
        ChatBackendError::Call("Script(\"AdmissionBusy chat_backend_busy:\")".into()).to_string(),
        "AdmissionBusy".to_owned(),
    ] {
        assert!(!is_admission_busy(&reason), "{reason}");
    }
}

#[test]
fn install_refusing_calls_during_a_running_turn_defers_the_reload_without_cutting_it() {
    let (old, _) = Generation::new("old");
    let (fixture, tabs) = live_tabs(1, &old);
    let service = &fixture.service;
    let tab = &tabs[0];
    let session = old.session(tab);
    old.busy.lock().insert(session.clone());

    // The install holds the bundle: every call into the running plugin is refused pre-entry.
    old.refusing.store(true, Ordering::SeqCst);
    let refused = service.chatbackend_poll(PLUGIN, &session, None);
    assert!(
        matches!(&refused, Err(error) if is_admission_busy(error)),
        "{refused:?}"
    );
    assert_not_failed(service, tab);
    let bound = service.chatbackend_bound_session(PLUGIN, &session).unwrap();
    assert_eq!(
        bound.current(),
        Ok(()),
        "a refused call never fails the session"
    );

    // The reload lands while the old VM still refuses: the turn's state is unknown, so it waits.
    let (new, new_polls) = Generation::new("new");
    service
        .chatbackend_registry
        .register(PLUGIN, Arc::new(new.clone()));
    let results = service.reopen_reloaded_chatbackend_tabs_now(PLUGIN);
    assert_eq!(
        results,
        vec![(tab.clone(), Ok(ChatBackendRebind::Deferred))]
    );
    assert!(old.closed.lock().is_empty(), "the running turn was cut");
    assert_eq!(backing_session(service, tab), Some(session.clone()));
    assert!(service.chatbackend_rebind_pending(tab));

    // The install ends; the turn keeps running on the old VM until it finishes.
    old.refusing.store(false, Ordering::SeqCst);
    let running = service.chatbackend_poll(PLUGIN, &session, None).unwrap();
    assert_eq!(running.done, Some(false));
    assert!(old.closed.lock().is_empty());
    assert_not_failed(service, tab);

    old.busy.lock().remove(&session);
    let _ = service.chatbackend_poll(PLUGIN, &session, None);
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let polled = new_polls
            .recv_timeout(remaining)
            .expect("the finished turn never moved to the new VM");
        if polled == new.session(tab) {
            break;
        }
    }
    assert_eq!(backing_session(service, tab), Some(new.session(tab)));
    assert_eq!(*old.closed.lock(), vec![session]);
    assert_not_failed(service, tab);
}

#[test]
fn restart_refuses_a_working_session_unless_forced_and_reopens_it_on_the_same_backend() {
    let (backend, _) = Generation::new("gen");
    let (fixture, tabs) = live_tabs(1, &backend);
    let service = &fixture.service;
    let tab = &tabs[0];
    let first = backend.session(tab);
    backend.busy.lock().insert(first.clone());

    let refused = service.chatbackend_restart_session(tab, false);
    assert!(
        matches!(&refused, Err(ChatBackendReopenError::Refused(reason)) if reason.contains("chat_backend_turn_active")),
        "{refused:?}"
    );
    assert_eq!(backing_session(service, tab), Some(first.clone()));
    assert!(backend.closed.lock().is_empty());
    assert!(service.chatbackend_bound_session(PLUGIN, &first).is_ok());

    assert_eq!(
        service.chatbackend_restart_session(tab, true),
        Ok(first.clone())
    );
    assert_eq!(*backend.closed.lock(), vec![first.clone()]);
    let mux = service.mux.read();
    let reopened = mux.get_tab(tab).unwrap();
    assert!(!reopened.restored_from_snapshot);
    assert_eq!(reopened.agent_session_id.as_deref(), Some(first.as_str()));
}

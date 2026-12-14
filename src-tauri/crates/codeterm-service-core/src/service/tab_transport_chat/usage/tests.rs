use super::*;
use crate::agent::chat_types::StructuredChat;
use crate::agent::kpi::KpiRecorder;
use crate::agent::kpi_ledger::KpiLedger;
use crate::chatbackend::{ChatBackendError, ChatBackendProvider};
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::token_usage::{CompletedUsage, TokenCounts};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

struct UsageBackend {
    unavailable: AtomicBool,
    calls: AtomicUsize,
}

impl ChatBackendProvider for UsageBackend {
    fn id(&self) -> &str {
        "rotterdom"
    }
    fn display_name(&self) -> &str {
        "Rotterdom"
    }
    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok("owned".into())
    }
    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }
    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }
    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
    fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        Ok(StructuredChat {
            done: Some(true),
            cursor: Some("completed".into()),
            ..Default::default()
        })
    }
    fn supports_completed_usage(&self) -> bool {
        true
    }
    fn completed_usage(&self, session: &str) -> Result<Vec<CompletedUsage>, ChatBackendError> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        assert_eq!(session, "owned");
        if self.unavailable.load(Ordering::Relaxed) {
            return Err(ChatBackendError::Call("temporarily unavailable".into()));
        }
        Ok(vec![CompletedUsage {
            response_id: "response-1".into(),
            timestamp: 1_780_000_000,
            tokens: TokenCounts {
                input: 20,
                uncached_input: 12,
                output: 6,
            },
            model: Some("actual-model".into()),
        }])
    }
}

#[test]
fn chatbackend_usage_poll_retry_reload_and_analytics_keep_exact_response_attribution() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let mut fixture = ServiceFixture::new(mux);
    let ledger = Arc::new(KpiLedger::open(fixture.temp.path()).unwrap());
    fixture.service.kpi = KpiRecorder::with_ledger(ledger.clone());
    let backend = Arc::new(UsageBackend {
        unavailable: AtomicBool::new(true),
        calls: AtomicUsize::new(0),
    });
    let svc = &fixture.service;
    svc.chatbackend_registry
        .register("rotterdom", backend.clone());
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some("rotterdom".into());
        target.agent_session_id = Some("owned".into());
        target.session_binding_nonce = Some("nonce".into());
        target.role = Some(crate::multiplexer::types::AgentRole::Worker);
        target.reasoning_effort_identity.requested = Some("high".into());
        target.backing = TabBacking::ChatBackend {
            plugin_id: "rotterdom".into(),
            session_id: "owned".into(),
        };
    }
    let bound = Arc::new(BoundSession::new(
        tab.clone(),
        backend.clone(),
        "nonce".into(),
    ));
    svc.ext::<Arc<TabReopenGuards>>()
        .sessions
        .lock()
        .insert(("rotterdom".into(), "owned".into()), bound.clone());
    assert_eq!(
        svc.chatbackend_poll("rotterdom", "owned", None)
            .unwrap()
            .done,
        Some(true)
    );
    svc.kpi.drain();
    assert!(ledger.list_all().unwrap().is_empty());
    backend.unavailable.store(false, Ordering::Relaxed);
    svc.chatbackend_poll("rotterdom", "owned", Some("completed"))
        .unwrap();
    svc.chatbackend_poll("rotterdom", "owned", Some("completed"))
        .unwrap();
    svc.kpi.drain();
    let recorded = ledger.list_all().unwrap();
    assert_eq!(backend.calls.load(Ordering::Relaxed), 2);
    assert_eq!(recorded.len(), 1);
    let synced_context = svc
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .context
        .clone()
        .expect("completion cursor transition must sync context even on empty-message done polls");
    assert_eq!(synced_context.used_tokens, 20);
    assert_eq!(synced_context.window_tokens, 0);
    assert_eq!(synced_context.source, "chatbackend-usage");
    assert_eq!(recorded[0].model.as_deref(), Some("actual-model"));
    assert_eq!(recorded[0].tab_id, tab);
    let query = serde_json::json!({"range":{"from":"2026-05-20","to":"2026-06-05","tz":"UTC"},
        "bucket":"week","group_by":"provider_model","filters":{"providers":["rotterdom"]}})
    .to_string();
    let snapshot: serde_json::Value =
        serde_json::from_str(&svc.analytics_snapshot_json(&query)).unwrap();
    // A completed row names no response span, so its fact is a documented duration reject
    // that analytics never counts; the token row above keeps the exact attribution.
    assert_eq!(
        snapshot["tokens"]["totals"],
        serde_json::json!({"new_input":0,"generated":0,"read_from_cache":0,"turns":0})
    );
    assert_eq!(
        ledger.usage_reject_counts_by_reason().unwrap(),
        vec![("duration_ms".to_string(), 1)]
    );
    svc.kpi.rebuild_usage().unwrap();
    assert_eq!(ledger.list_all().unwrap(), recorded);
    let reopened = Arc::new(KpiLedger::open(fixture.temp.path()).unwrap());
    assert_eq!(reopened.list_all().unwrap(), recorded);
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("replaced".into());
    svc.record_chatbackend_completed_usage(
        "rotterdom",
        "owned",
        &bound,
        &StructuredChat {
            cursor: Some("new".into()),
            ..Default::default()
        },
    );
    svc.kpi.drain();
    assert_eq!(ledger.list_all().unwrap(), recorded);
    fixture.service.kpi = KpiRecorder::with_ledger(reopened.clone());
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("nonce".into());
    fixture
        .service
        .ext::<Arc<TabReopenGuards>>()
        .sessions
        .lock()
        .insert(
            ("rotterdom".into(), "owned".into()),
            Arc::new(BoundSession::new(tab, backend, "nonce".into())),
        );
    fixture
        .service
        .chatbackend_poll("rotterdom", "owned", None)
        .unwrap();
    fixture.service.kpi.drain();
    assert_eq!(reopened.list_all().unwrap(), recorded);
}

#[test]
fn completed_usage_cursor_keeps_failed_reads_retryable_and_refuses_stale_completions() {
    let mut cursor = UsageCursor::default();
    let first = Some("one".into());
    let second = Some("two".into());
    let old = cursor.begin(&first).unwrap();
    let current = cursor.begin(&second).unwrap();
    cursor.finish(current, second.clone());
    cursor.finish(old, first.clone());
    assert_eq!(cursor.begin(&second), None);
    assert!(cursor.begin(&first).is_some());
    assert!(cursor.begin(&first).is_some());
    let active = cursor.begin(&first).unwrap();
    assert_eq!(cursor.begin(&second), None);
    cursor.finish(active, first.clone());
    assert_eq!(cursor.begin(&first), None);
}

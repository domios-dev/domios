use std::sync::Arc;

use parking_lot::Mutex;

use super::super::liveness::BoundSession;
use super::super::TabReopenGuards;
use crate::agent::chat_types::{ChatMsg, ChatTimelineMarker, StructuredChat};
use crate::agent::provider::ModelInfo;
use crate::chatbackend::history_page::HistoryPage;
use crate::chatbackend::{ChatBackendError, ChatBackendProvider};
use crate::multiplexer::types::TabBacking;
use crate::service::tab_chat::history_gap;
use crate::service::test_fixture::ServiceFixture;

const PLUGIN: &str = "history-page-fixture";
const ROWS: usize = 8;

/// A backend log of rows `r0..r7` paged three at a time by an opaque `"before:N"` cursor.
struct PagedLog {
    requests: Mutex<Vec<(String, Option<String>, usize)>>,
    stuck: bool,
}

impl ChatBackendProvider for PagedLog {
    fn id(&self) -> &str {
        PLUGIN
    }

    fn supports_history_page(&self) -> bool {
        true
    }

    fn history_page(
        &self,
        session_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<HistoryPage, ChatBackendError> {
        self.requests
            .lock()
            .push((session_id.into(), cursor.map(str::to_owned), limit));
        if self.stuck {
            return Ok(HistoryPage {
                messages: Vec::new(),
                cursor: cursor.map(str::to_owned),
            });
        }
        let end = cursor
            .and_then(|cursor| cursor.strip_prefix("before:")?.parse().ok())
            .unwrap_or(ROWS);
        let start = end.saturating_sub(3);
        Ok(HistoryPage {
            messages: (start..end)
                .map(|i| ChatMsg {
                    id: format!("r{i}"),
                    kind: "assistant".into(),
                    content: format!("row {i}"),
                    ..Default::default()
                })
                .collect(),
            cursor: (start > 0).then(|| format!("before:{start}")),
        })
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok("s1".into())
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        Ok(StructuredChat::default())
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
}

fn bound(stuck: bool) -> (ServiceFixture, String, Arc<PagedLog>, Arc<BoundSession>) {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let backend = Arc::new(PagedLog {
        requests: Mutex::new(Vec::new()),
        stuck,
    });
    let svc = &fixture.service;
    svc.chatbackend_registry
        .register_and_wait(PLUGIN, backend.clone());
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some(PLUGIN.into());
        target.agent_session_id = Some("s1".into());
        target.session_binding_nonce = Some("nonce-1".into());
        target.backing = TabBacking::ChatBackend {
            plugin_id: PLUGIN.into(),
            session_id: "s1".into(),
        };
    }
    let session = Arc::new(BoundSession::new(
        tab.clone(),
        backend.clone(),
        "nonce-1".into(),
    ));
    svc.ext::<Arc<TabReopenGuards>>()
        .sessions
        .lock()
        .insert((PLUGIN.into(), "s1".into()), session.clone());
    (fixture, tab, backend, session)
}

fn gap_cursor(row: &ChatMsg) -> Option<Option<String>> {
    match &row.timeline_marker {
        Some(ChatTimelineMarker::HistoryGap { cursor, .. }) => Some(cursor.clone()),
        _ => None,
    }
}

#[test]
fn scroll_pages_walk_the_backend_log_once_through_gap_rows() {
    let (fixture, tab, backend, _) = bound(false);
    let mut cursor: Option<String> = None;
    let mut pages = Vec::new();
    loop {
        let rows =
            history_gap::backend_log_page(&fixture.service, &tab, "s1", cursor.as_deref()).unwrap();
        let next = rows.first().and_then(gap_cursor);
        let ids: Vec<_> = rows
            .iter()
            .filter(|row| gap_cursor(row).is_none())
            .map(|row| row.id.clone())
            .collect();
        pages.push(ids);
        match next {
            Some(next) => cursor = next,
            None => break,
        }
    }
    let ids: Vec<_> = pages.into_iter().rev().flatten().collect();
    assert_eq!(ids, (0..ROWS).map(|i| format!("r{i}")).collect::<Vec<_>>());
    let requests = backend.requests.lock();
    assert_eq!(
        requests[0],
        ("s1".to_string(), None, 100usize),
        "the first page starts below poll"
    );
    assert!(requests
        .iter()
        .all(|(session, _, limit)| session == "s1" && *limit == 100));
}

#[test]
fn backend_log_pages_refuse_foreign_failed_and_stuck_sessions() {
    let (fixture, tab, _, session) = bound(false);
    assert!(history_gap::backend_log_page(&fixture.service, &tab, "other", None).is_err());
    assert!(fixture
        .service
        .chatbackend_history_page("unknown-plugin", "s1", None, 100)
        .is_err());
    session.fail("fixture failure");
    assert!(history_gap::backend_log_page(&fixture.service, &tab, "s1", None).is_err());

    let (stuck, tab, _, _) = bound(true);
    let error =
        history_gap::backend_log_page(&stuck.service, &tab, "s1", Some("before:4")).unwrap_err();
    assert!(error.contains("did not advance"), "{error}");
}

#[test]
fn host_window_start_continues_into_the_backend_log_only_when_it_pages() {
    let row = |id: &str| ChatMsg {
        id: id.into(),
        kind: "user".into(),
        ..Default::default()
    };
    let mut rows = vec![row("a")];
    history_gap::continue_in_backend_log(true, "s1", &mut rows);
    assert_eq!(gap_cursor(&rows[0]), Some(None));
    assert_eq!(rows[1].id, "a");
    history_gap::continue_in_backend_log(true, "s1", &mut rows);
    assert_eq!(rows.len(), 2, "a window already led by a gap keeps it");

    let mut plain = vec![row("a")];
    history_gap::continue_in_backend_log(false, "s1", &mut plain);
    assert_eq!(plain.len(), 1);
    let mut empty = Vec::new();
    history_gap::continue_in_backend_log(true, "s1", &mut empty);
    assert!(
        empty.is_empty(),
        "a fresh session has nothing older to page"
    );
}

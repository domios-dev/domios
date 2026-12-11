//! Native/JS parity and routing for the `historyPage` chatBackend verb.

use super::*;

/// Shared fixture: a log of rows `r0..r9` whose newest two `poll` still holds; older rows
/// page newest-first by an opaque `"before:N"` cursor.
const ROWS: usize = 10;
const FIXTURE_JS: &str = r#"
const ROWS = 10;
const SLACK = 16;
module.exports.default = {
  poll() { return {messages: [], cursor: null}; },
  historyPage(sessionId, cursor, limit) {
    if (sessionId !== "s1") throw new Error("session is not open");
    let end = ROWS - 2;
    if (cursor !== null) {
      const match = /^before:(\d+)$/.exec(cursor);
      if (!match) throw new Error("invalid cursor");
      end = Number(match[1]);
    }
    if (limit === 199) return {messages: Array.from({length: 199 + SLACK + 1}, (_, i) => ({id: "x" + i, type: "assistant", content: "x"})), cursor: null};
    const start = Math.max(0, end - Math.min(limit, 3));
    const messages = [];
    for (let i = start; i < end; i++) messages.push({id: "r" + i, type: i % 2 ? "assistant" : "user", content: "row " + i});
    return {messages, cursor: start > 0 ? "before:" + start : null};
  },
};
"#;

struct NativeHistory;

impl ChatBackendProvider for NativeHistory {
    fn id(&self) -> &str {
        "history-page-fixture"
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
        if session_id != "s1" {
            return Err(ChatBackendError::Call("session is not open".into()));
        }
        let end = match cursor {
            None => ROWS - 2,
            Some(cursor) => cursor
                .strip_prefix("before:")
                .and_then(|n| n.parse().ok())
                .ok_or_else(|| ChatBackendError::Call("invalid cursor".into()))?,
        };
        let start = end.saturating_sub(limit.min(3));
        let messages = (start..end)
            .map(|i| ChatMsg {
                id: format!("r{i}"),
                kind: if i % 2 == 1 { "assistant" } else { "user" }.into(),
                content: format!("row {i}"),
                ..Default::default()
            })
            .collect();
        Ok(HistoryPage {
            messages,
            cursor: (start > 0).then(|| format!("before:{start}")),
        })
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        unreachable!()
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        unreachable!()
    }

    fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        unreachable!()
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        unreachable!()
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        unreachable!()
    }
}

fn js_backend(history_page: Option<bool>, source: &str) -> JsChatBackend {
    let mut chat_backend = serde_json::json!({ "spawnable": true });
    if let Some(declared) = history_page {
        chat_backend["historyPage"] = declared.into();
    }
    let manifest: PluginManifest = serde_json::from_value(serde_json::json!({
        "id": "history-page-fixture", "version": "0.1.0", "hostIoJobs": true,
        "displayName": "History Page Fixture",
        "capabilities": { "chatBackend": chat_backend }
    }))
    .unwrap();
    let vm = PluginVm::from_source("history-page-fixture", source.into()).unwrap();
    JsChatBackend::from_manifest(std::sync::Arc::new(vm), &manifest)
}

fn walk(backend: &dyn ChatBackendProvider) -> Vec<(Vec<(String, String)>, Option<String>)> {
    let mut pages = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = backend.history_page("s1", cursor.as_deref(), 100).unwrap();
        let rows = page
            .messages
            .iter()
            .map(|row| (row.id.clone(), row.kind.clone()))
            .collect();
        pages.push((rows, page.cursor.clone()));
        match page.cursor {
            Some(next) => cursor = Some(next),
            None => return pages,
        }
    }
}

#[test]
fn history_page_native_js_parity_walks_the_whole_log_once() {
    let js = js_backend(Some(true), FIXTURE_JS);
    assert!(js.supports_history_page());
    let pages = walk(&js);
    assert_eq!(pages, walk(&NativeHistory));
    let ids: Vec<_> = pages
        .iter()
        .rev()
        .flat_map(|(rows, _)| rows.iter().map(|(id, _)| id.clone()))
        .collect();
    assert_eq!(
        ids,
        (0..ROWS - 2).map(|i| format!("r{i}")).collect::<Vec<_>>()
    );
    for (session, cursor) in [("foreign", None), ("s1", Some("bogus"))] {
        let js_error = js
            .history_page(session, cursor, 100)
            .unwrap_err()
            .to_string();
        let ChatBackendError::Call(reason) = NativeHistory
            .history_page(session, cursor, 100)
            .unwrap_err()
        else {
            panic!("native history refusal is a call error");
        };
        assert!(js_error.contains(&reason), "{js_error} carries {reason}");
    }
}

#[test]
fn history_page_forwards_cursor_and_clamped_limit_to_the_plugin() {
    let source = format!(
        "{FIXTURE_JS}\nconst base = module.exports.default.historyPage;\nmodule.exports.default.historyPage = function(s, c, l) {{ if (l < 1 || l > 200) throw new Error('unclamped ' + l); return base(s, c, l); }};"
    );
    let js = js_backend(Some(true), &source);
    for limit in [0, 1, 500] {
        assert!(
            js.history_page("s1", Some("before:5"), limit).is_ok(),
            "limit {limit} reaches the plugin clamped"
        );
    }
    let page = js.history_page("s1", Some("before:5"), 1).unwrap();
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].id, "r4");
    assert_eq!(page.cursor.as_deref(), Some("before:4"));
}

#[test]
fn history_page_refuses_undeclared_missing_and_oversized_pages() {
    for declared in [None, Some(false)] {
        let js = js_backend(declared, FIXTURE_JS);
        assert!(
            !js.supports_history_page(),
            "the manifest flag gates the verb"
        );
        assert!(js.history_page("s1", None, 100).is_err());
    }
    let missing = js_backend(
        Some(true),
        "module.exports.default = { poll() { return []; } };",
    );
    assert!(
        !missing.supports_history_page(),
        "a declared flag needs the export too"
    );
    let oversized = js_backend(Some(true), FIXTURE_JS)
        .history_page("s1", None, 199)
        .unwrap_err()
        .to_string();
    assert!(
        oversized.contains("exceeds the requested page size"),
        "{oversized}"
    );
    let empty_cursor = js_backend(
        Some(true),
        "module.exports.default = { historyPage() { return {messages: [], cursor: ''}; } };",
    )
    .history_page("s1", None, 100)
    .unwrap_err()
    .to_string();
    assert!(empty_cursor.contains("invalid cursor"), "{empty_cursor}");
}

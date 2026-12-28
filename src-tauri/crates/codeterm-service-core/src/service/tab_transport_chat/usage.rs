use super::liveness::BoundSession;
use super::*;
use crate::multiplexer::types::TabBacking;

#[derive(Default)]
pub(super) struct UsageCursor {
    generation: u64,
    recorded: Option<Option<String>>,
}

impl UsageCursor {
    fn begin(&mut self, cursor: &Option<String>) -> Option<u64> {
        if self.recorded.as_ref() == Some(cursor) {
            return None;
        }
        self.generation = self.generation.checked_add(1)?;
        Some(self.generation)
    }

    fn finish(&mut self, generation: u64, cursor: Option<String>) {
        if self.generation == generation {
            self.recorded = Some(cursor);
        }
    }
}

impl ServiceContext {
    pub(super) fn record_chatbackend_completed_usage(
        &self,
        plugin: &str,
        session: &str,
        bound: &BoundSession,
        delta: &StructuredChat,
    ) {
        let current = || {
            let mux = self.mux.read();
            mux.get_tab(&bound.tab_id).is_some_and(|tab| {
                tab.session_binding_nonce.as_deref() == Some(bound.binding_nonce.as_str())
                    && matches!(&tab.backing, TabBacking::ChatBackend { plugin_id, session_id }
                        if plugin_id == plugin && session_id == session)
            })
        };
        if !current() || bound.current().is_err() {
            return;
        }
        let cursor = delta
            .cursor
            .as_ref()
            .map(|cursor| format!("cursor:{cursor}"))
            .or_else(|| delta.messages.last().map(|row| format!("item:{}", row.id)));
        let Some(generation) = bound.usage_cursor.lock().begin(&cursor) else {
            return;
        };
        let mut last_input: Option<u64> = None;
        if bound.provider.supports_completed_usage() {
            let rows = match bound.provider.completed_usage(session) {
                Ok(rows) => rows,
                Err(error) => {
                    log::debug!("[kpi] completed usage unavailable: {error}");
                    return;
                }
            };
            if !current()
                || bound.current().is_err()
                || rows.len() > 1024
                || rows.iter().any(|row| {
                    row.response_id.is_empty() || row.tokens.uncached_input > row.tokens.input
                })
            {
                return;
            }
            last_input = rows.last().map(|row| row.tokens.input);
            if self.kpi.is_enabled() {
                let mut attribution = match self.kpi_attribution(&bound.tab_id) {
                    Ok(attribution) if attribution.provider == plugin => attribution,
                    _ => return,
                };
                attribution.mark_quota_stamped();
                for row in rows {
                    let identity = serde_json::json!([plugin, session, row.response_id]);
                    let mut attribution = attribution.clone();
                    attribution.model = row.model.filter(|model| !model.is_empty());
                    // Completed rows carry no response span: the token event is kept and the
                    // ledger's own fact validation decides whether a usage fact is written.
                    self.kpi.record_runtime_usage(
                        crate::agent::kpi_ledger::UsageCandidate {
                            event: attribution.token_event_at(
                                row.tokens,
                                row.timestamp,
                                format!("usage:runtime:{identity}"),
                            ),
                            session_id: Some(session.to_string()),
                            response_id: Some(row.response_id.clone()),
                            ts_end_ms: None,
                        },
                        None,
                    );
                }
            }
        }
        let context = bound
            .provider
            .session_info(session)
            .ok()
            .and_then(|info| info.context)
            .or_else(|| {
                last_input.map(|used_tokens| codeterm_types::agent::context::TurnContext {
                    observation: None,
                    used_tokens,
                    window_tokens: 0,
                    compaction_threshold_tokens: None,
                    cost_usd: None,
                    tokens_per_sec: None,
                    source: "chatbackend-usage".into(),
                })
            });
        if !current() || bound.current().is_err() {
            return;
        }
        if let Some(context) = context {
            crate::service::context_feed::apply_chatbackend(
                self,
                plugin,
                session,
                &bound.tab_id,
                &bound.binding_nonce,
                context,
            );
        }
        bound.usage_cursor.lock().finish(generation, cursor);
    }
}

#[cfg(test)]
mod tests;
